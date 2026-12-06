// Description:
//    Mock Slack adapter

const { EventEmitter } = require('events');

module.exports = (robot) => {
  robot.adapterName = 'slack';
  robot.adapter.socket = new EventEmitter();
};
