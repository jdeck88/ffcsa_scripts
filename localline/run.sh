#!/bin/bash

# This script is designed to first setup the a particular Node environment
# and then execute particular node scripts

# use NVM to get latest node
#export NVM_DIR=$HOME/.nvm;
#source $NVM_DIR/nvm.sh;

# Change to the current location
cd "$(dirname "$0")"

# Check if the correct number of arguments is provided
if [ "$#" -ne 1 ]; then
    echo "Usage: $0 <node_script>"
    exit 1
fi

# Assign the argument to a variable
node_script="$1"

notify_subscription_failure() {
  /usr/bin/python3 subscription_failure_alert.py --exit-code "$1" --stage "$2" >> data/output.log 2>&1
  if [ "$?" -ne 0 ]; then
    echo "Subscription failure alert could not be delivered; check the alert outbox and data/output.log." >&2
  fi
}

if [ "$node_script" == "subscriptions.js" ]; then
  # Retry undelivered alerts even while financial processing is intentionally paused.
  /usr/bin/python3 subscription_failure_alert.py --flush >> data/output.log 2>&1
  if [ -f data/subscriptions.paused ]; then
    echo "Subscription processing is paused for credit reconciliation." >> data/output.log
    exit 0
  fi
fi

# Check if the Node.js script exists
if [ ! -f "$node_script" ]; then
    echo "Error: Node.js script not found: $node_script"
    if [ "$node_script" == "subscriptions.js" ]; then
      notify_subscription_failure 1 startup
    fi
    exit 1
fi

# Execute the Node.js script
if [ "$node_script" == "subscriptions.js" ]; then
  FFCSA_FAILURE_ALERT_HANDLED_BY_WRAPPER=1 timeout --signal=TERM --kill-after=30s 1800 node "$node_script" >> data/output.log 2>&1
else
  node "$node_script" >> data/output.log 2>&1
fi
script_status=$?
if [ "$script_status" -ne 0 ] && [ "$node_script" == "subscriptions.js" ]; then
  notify_subscription_failure "$script_status" processing
  exit "$script_status"
fi

if [ "$node_script" == "subscriptions.js" ]; then
  subscription_git_step() {
    "$@" >> data/output.log 2>&1
    local step_status=$?
    if [ "$step_status" -ne 0 ]; then
      notify_subscription_failure "$step_status" repository_sync
      exit "$step_status"
    fi
  }
  subscription_git_step git pull
  subscription_changes=$(git status -s -- 'data/order_data_*.csv')
  status_result=$?
  if [ "$status_result" -ne 0 ]; then
    notify_subscription_failure "$status_result" repository_sync
    exit "$status_result"
  fi
  if [[ -n "$subscription_changes" ]]; then
    # Keep private journals/exports ignored; update existing CSV ledgers only.
    subscription_git_step git add --update -- 'data/order_data_*.csv'
    subscription_git_step git commit -m "Update data files"
    subscription_git_step git push
    echo "Changes pushed to GitHub."
  else
    echo "No changes in data files."
  fi
  exit 0
fi

git pull
# Run github push when subscriptions file is run...
echo $1
if [ "$1" == "pricelist_checker.js" ]; then
  if [[ -n $(git status -s data/*_analytics.csv) ]]; then
    git add data/*_analytics.csv
    git commit -m "Update data files"
    git push
    echo "Changes pushed to GitHub."
  else
    echo "No changes in data files."
  fi
fi
if [ "$1" == "monthly_vendors.js" ]; then
  shopt -s nullglob  # prevents literal *.xlsx if no match
  files=(data/products_*.xlsx)

  if [ ${#files[@]} -gt 0 ]; then
    if [[ -n $(git status -s "${files[@]}") ]]; then
      git add "${files[@]}"
      git commit -m "Update pricelists generated... as a historical record since LL does not maintain them"
      git push
      echo "✅ Changes pushed to GitHub."
    else
      echo "ℹ️ No changes in data files."
    fi
  else
    echo "⚠️ No product Excel files found in data/."
  fi
fi
if [ "$1" == "fulfillment_strategies.js" ]; then
  if [[ -n $(git status -s data/delivery_data.tsv ../docs/delivery_data.html) ]]; then
    git add data/delivery_data.tsv ../docs/delivery_data.html
    git commit -m "Update fulfillment strategies file"
    git push
    echo "Changes pushed to GitHub."
  else
    echo "No changes in data files."
  fi
fi
